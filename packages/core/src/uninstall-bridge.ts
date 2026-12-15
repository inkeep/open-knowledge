export const UNINSTALL_RESULT_WAIT_TIMEOUT_MS = 10 * 60_000;

export interface UninstallBrainRow {
  readonly path: string;
  readonly open: boolean;
  readonly recent: boolean;
  readonly running: boolean;
}

export interface UninstallNoticeChecklistItem {
  readonly label: string;
  readonly detail?: string;
  readonly done: boolean;
}

export interface UninstallNoticeScreen {
  readonly subtitle?: string;
  readonly checklist?: readonly UninstallNoticeChecklistItem[];
  readonly logRevealLabel?: string;
  readonly title: string;
  readonly paragraphs: readonly string[];
  readonly footnote?: string;
  readonly log?: string;
  readonly confirmLabel: string;
  readonly cancelLabel?: string;
  readonly danger?: boolean;
}

export type UninstallScreenSpec =
  | { readonly kind: 'picker'; readonly projects: readonly UninstallBrainRow[] }
  | { readonly kind: 'survey'; readonly accountEmail?: string }
  | { readonly kind: 'progress'; readonly awaitResult?: boolean }
  | { readonly kind: 'result'; readonly outcome: 'success' | 'failure' }
  | { readonly kind: 'notice'; readonly notice: UninstallNoticeScreen };

export type UninstallIntent =
  | { readonly kind: 'progress-shown' }
  | { readonly kind: 'picker-confirm'; readonly selectedIndexes: readonly number[] }
  | { readonly kind: 'picker-cancel' }
  | {
      readonly kind: 'survey-send';
      readonly reason?: string;
      readonly note?: string;
      readonly email?: string;
    }
  | { readonly kind: 'survey-skip' }
  | { readonly kind: 'notice-confirm' }
  | { readonly kind: 'notice-cancel' }
  | { readonly kind: 'notice-reveal-log' };

export type UninstallDispatchRequest = { readonly kind: 'ready' } | UninstallIntent;

export type UninstallDispatchResult =
  | { readonly kind: 'screen'; readonly screen: UninstallScreenSpec }
  | { readonly kind: 'accepted' }
  | { readonly kind: 'refused'; readonly reason: 'unknown-window' | 'invalid-intent' };

export interface OkUninstallBridge {
  ready(): Promise<UninstallDispatchResult>;
  send(intent: UninstallIntent): Promise<UninstallDispatchResult>;
}
