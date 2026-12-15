export interface BrainNavigation {
  readonly accountChanged: boolean;
  readonly saving: boolean;
  readonly saved: boolean;
  readonly presented: boolean;
  readonly loginUrl: string | null;
}

export type RecoveryDialogView =
  | { readonly kind: 'hidden' }
  | { readonly kind: 'blocking' }
  | { readonly kind: 'saving' }
  | { readonly kind: 'finishing' }
  | { readonly kind: 'save-failed' }
  | { readonly kind: 'sign-in' }
  | { readonly kind: 'account-changed' };

export function recoveryDialogView({
  navigation: { accountChanged, saving, saved, presented, loginUrl },
  slowSave,
  accountOnSyncDot,
}: {
  readonly navigation: BrainNavigation;
  readonly slowSave: boolean;
  readonly accountOnSyncDot: boolean;
}): RecoveryDialogView {
  if (presented && saving) return { kind: 'hidden' };
  if (saving && !slowSave && !accountChanged && loginUrl === null) return { kind: 'blocking' };
  if (saving) return { kind: saved ? 'finishing' : 'saving' };
  if (accountOnSyncDot) return { kind: 'hidden' };
  if (loginUrl !== null) return { kind: saved ? 'sign-in' : 'save-failed' };
  if (accountChanged) return { kind: 'account-changed' };
  return { kind: 'hidden' };
}
