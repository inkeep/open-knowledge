export type SignOutOutcome = 'partial' | 'none';

export function signOutOutcome(body: unknown): SignOutOutcome | null {
  return typeof body === 'object' && body !== null && 'success' in body && body.success === true
    ? null
    : 'partial';
}

export function launcherAfterSignOut(origin: string = window.location.origin): string {
  return new URL('/', origin).href;
}
