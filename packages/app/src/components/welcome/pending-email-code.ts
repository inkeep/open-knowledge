import { type PendingEmailCode, PendingEmailCodeSchema } from './email-code-state';

// precedent #scoped-storage-names: the sign-in page's pre-account exception, in this tab's session storage only.
const PENDING_EMAIL_CODE_KEY = 'ok-pending-email-code-v1';

export function readPendingEmailCode(): PendingEmailCode | null {
  try {
    const raw = window.sessionStorage.getItem(PENDING_EMAIL_CODE_KEY);
    if (raw === null) return null;
    const parsed = PendingEmailCodeSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function rememberPendingEmailCode(pending: PendingEmailCode): void {
  try {
    window.sessionStorage.setItem(PENDING_EMAIL_CODE_KEY, JSON.stringify(pending));
  } catch {}
}

export function forgetPendingEmailCode(): void {
  try {
    window.sessionStorage.removeItem(PENDING_EMAIL_CODE_KEY);
  } catch {}
}
