import type { CollabUrlError } from '@/lib/use-collab-url';

export type BrainConnectingView =
  | { readonly kind: 'needs-connection' }
  | { readonly kind: 'gave-up' }
  | { readonly kind: 'connecting'; readonly retrying: boolean };

export function brainConnectingView(
  online: boolean,
  collabTerminal: boolean,
  collabLastError: CollabUrlError | null,
): BrainConnectingView {
  if (!online && collabLastError?.kind === 'error' && collabLastError.code === 'network')
    return { kind: 'needs-connection' };
  if (collabTerminal) return { kind: 'gave-up' };
  return { kind: 'connecting', retrying: collabLastError !== null };
}
